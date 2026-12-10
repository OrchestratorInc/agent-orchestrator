//go:build windows

package gitworktree

import (
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"golang.org/x/sys/windows"
)

func isRetryableRemoveError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
