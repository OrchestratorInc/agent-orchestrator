//go:build !windows

package persistenthost

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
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
	out, err := aoprocess.Command("ps", "-A", "-ww", "-o", "pid=,etime=,command=").Output()
	if err != nil {
		return nil, err
	}
	return parseHostProcesses(string(out), dataDir, os.Getpid(), processArgs), nil
}

// stopHostTree stops a host that cannot be asked to stop, and the providers it
// started, each of which leads its own process group.
func stopHostTree(pid int) error {
	if pid <= 1 {
		return nil
	}
	out, err := aoprocess.Command("ps", "-A", "-o", "pid=,ppid=").Output()
	if err != nil {
		return err
	}
	var providers []int
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || fields[1] != strconv.Itoa(pid) {
			continue
		}
		if child, err := strconv.Atoi(fields[0]); err == nil && child > 1 {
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
