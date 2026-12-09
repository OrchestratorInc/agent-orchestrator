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
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

func configureProviderProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func startProviderProcess(cmd *exec.Cmd) (func(), error) {
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return func() {}, nil
}

// killProviderProcess asks the provider's process group to exit before it
// kills it, so the agent can stop the commands it runs in groups of their own.
func killProviderProcess(_ context.Context, cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	return aoprocess.TerminateGroup(cmd.Process.Pid, 2*time.Second)
}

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

// listHostProcesses lists the live chat hosts serving dataDir.
func listHostProcesses(dataDir string) ([]hostProcess, error) {
	ids, err := procmem.Identities(context.Background())
	if err != nil {
		return nil, err
	}
	return hostProcesses(ids, dataDir, os.Getpid(), time.Now(), processArgs), nil
}

// stopHostTree stops a host that cannot be asked to stop, and the providers it
// started, each of which leads its own process group.
func stopHostTree(h hostProcess) error {
	pid := h.pid
	if pid <= 1 {
		return nil
	}
	ids, err := procmem.Identities(context.Background())
	if err != nil {
		return err
	}
	// Stopping earlier hosts can take seconds, and a host that exited meanwhile
	// can have its pid reused. Signal only the process that was listed.
	if id, ok := ids[pid]; !ok || !id.Known() || id.Start != h.start {
		return nil
	}
	var providers []int
	for child, id := range ids {
		if id.PPID == pid && child > 1 {
			providers = append(providers, child)
		}
	}
	// Kill the host before its provider: a host whose provider exits removes
	// the session's descriptor and lock by name, and those now belong to the
	// session's live host.
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	var errs []error
	for _, provider := range providers {
		errs = append(errs, aoprocess.TerminateGroup(provider, 2*time.Second))
	}
	return errors.Join(errs...)
}
