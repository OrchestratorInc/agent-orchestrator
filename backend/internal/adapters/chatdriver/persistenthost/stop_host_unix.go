//go:build !windows

package persistenthost

import (
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// terminateHostProcess asks the host's session group to exit, then kills it.
// The host starts with Setsid, so its pid is its process group id.
func terminateHostProcess(pid int, grace time.Duration) error {
	return aoprocess.TerminateGroup(pid, grace)
}
