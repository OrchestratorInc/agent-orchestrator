//go:build windows

package claudecode

import (
	"time"

	"golang.org/x/sys/windows"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// claudeConfigRetry waits out a running Claude Code holding the global config
// open, which Windows reports as a sharing, lock or access violation.
type claudeConfigRetry struct {
	deadline time.Time
	delay    time.Duration
}

func newClaudeConfigRetry() *claudeConfigRetry {
	return &claudeConfigRetry{deadline: time.Now().Add(3 * time.Second), delay: 10 * time.Millisecond}
}

func (r *claudeConfigRetry) again(err error) bool {
	if err == nil || !transientClaudeConfigError(err) || time.Now().After(r.deadline) {
		return false
	}
	time.Sleep(r.delay)
	r.delay = min(r.delay*2, 250*time.Millisecond)
	return true
}

func transientClaudeConfigError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
