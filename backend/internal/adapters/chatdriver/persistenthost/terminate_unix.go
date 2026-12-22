//go:build !windows

package persistenthost

import (
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// terminateChatHost ends the host's session group, which holds the provider
// it started. A host that is not its group leader is killed alone.
func terminateChatHost(pid int) error {
	if pid <= 0 {
		return nil
	}
	if pgid, err := syscall.Getpgid(pid); err == nil && pgid == pid {
		return aoprocess.TerminateGroup(pid, 2*time.Second)
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}
