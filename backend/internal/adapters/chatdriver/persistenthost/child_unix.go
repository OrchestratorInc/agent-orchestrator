//go:build !windows

package persistenthost

import (
	"context"
	"os"
	"os/exec"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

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

// stopHostTree stops a host that cannot be asked to stop, and every process
// it started. The host leads its own session, which its providers and their
// children stay in even after a group's leader exits, so the session finds
// them where parent pids would not: a provider wrapper that exited but was
// not reaped yet is a zombie, left out of the process table, while its child
// keeps running in the wrapper's process group.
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
	members := map[int]string{}
	groups := map[int]struct{}{}
	for member, id := range ids {
		if member <= 1 || member == pid {
			continue
		}
		if sid, err := unix.Getsid(member); err != nil || sid != pid {
			continue
		}
		if pgid, err := unix.Getpgid(member); err == nil && pgid > 1 {
			members[member] = id.Start
			groups[pgid] = struct{}{}
		}
	}
	// Freeze the host before stopping its providers: a host from an older build
	// whose provider exits removes the session's descriptor and lock by name,
	// and those may now belong to the session's live host. A frozen host also
	// stays in the process table, so if a provider outlives the wait below, the
	// next sweep finds the host again and fails again, instead of starting a
	// second provider beside the first.
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	// Ask, then force. Exit is judged from the process table, which leaves out
	// the zombies the frozen host cannot reap, never from the signal result: a
	// provider keeps its session's conversation until it has exited (a Codex
	// app-server keeps the thread's writer), so a replacement must not start
	// before then.
	signalGroups(groups, syscall.SIGTERM)
	if awaitProviders(members, 2*time.Second) != nil {
		signalGroups(groups, syscall.SIGKILL)
		if err := awaitProviders(members, 2*time.Second); err != nil {
			return err
		}
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}

// signalGroups sends sig to each process group. A group that is gone, or
// holds only zombies (EPERM on macOS), needs nothing more.
func signalGroups(groups map[int]struct{}, sig syscall.Signal) {
	for pgid := range groups {
		_ = syscall.Kill(-pgid, sig)
	}
}

// awaitProviders is awaitProvidersExit, replaceable in tests.
var awaitProviders = awaitProvidersExit

// awaitProvidersExit waits up to limit until none of providers (pid to start
// identity) is running, and fails if one still is.
func awaitProvidersExit(providers map[int]string, limit time.Duration) error {
	deadline := time.Now().Add(limit)
	for {
		ids, err := procmem.Identities(context.Background())
		if err != nil {
			return err
		}
		running := stillRunning(ids, providers)
		if len(running) == 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.Errorf("chat host providers %v still running after SIGKILL", running)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
