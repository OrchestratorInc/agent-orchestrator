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
	providers := map[int]string{}
	for child, id := range ids {
		if id.PPID == pid && child > 1 {
			providers[child] = id.Start
		}
	}
	// Kill the host before its provider: a host whose provider exits removes
	// the session's descriptor and lock by name, and those now belong to the
	// session's live host.
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	var errs []error
	for provider := range providers {
		errs = append(errs, aoprocess.TerminateGroup(provider, 2*time.Second))
	}
	// TerminateGroup returns as soon as it sends SIGKILL, but a provider keeps
	// its session's conversation until it has exited: a Codex app-server keeps
	// the thread's writer. A replacement must not start before then.
	errs = append(errs, awaitProvidersExit(providers, 2*time.Second))
	return errors.Join(errs...)
}

// awaitProvidersExit waits up to limit until none of providers (pid to start
// identity) is running, and fails if one still is.
func awaitProvidersExit(providers map[int]string, limit time.Duration) error {
	deadline := time.Now().Add(limit)
	for {
		ids, err := procmem.Identities(context.Background())
		if err != nil {
			return err
		}
		var running []int
		for pid, start := range providers {
			if id, ok := ids[pid]; ok && id.Start == start {
				running = append(running, pid)
			}
		}
		if len(running) == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.Errorf("chat host providers %v still running after SIGKILL", running)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
