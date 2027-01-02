//go:build windows

package project

import (
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"golang.org/x/sys/windows"
)

func isCloneRenameRetryable(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION)
}
