//go:build windows

package claudecode

import (
	"time"

	"golang.org/x/sys/windows"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// retryClaudeConfigIO retries op while a running Claude Code holds the global
// config open, which Windows reports as a sharing, lock or access violation.
func retryClaudeConfigIO(op func() error) error {
	delay := 10 * time.Millisecond
	deadline := time.Now().Add(3 * time.Second)
	for {
		err := op()
		if err == nil || !transientClaudeConfigError(err) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(delay)
		delay = min(delay*2, 250*time.Millisecond)
	}
}

func transientClaudeConfigError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
