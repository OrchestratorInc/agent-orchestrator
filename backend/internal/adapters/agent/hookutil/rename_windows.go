//go:build windows

package hookutil

import (
	"golang.org/x/sys/windows"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// isTransientRenameError matches the errors MoveFileEx returns while another
// handle on the target is still open. A target that stays read-only or
// locked still fails once the bounded retry runs out.
func isTransientRenameError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
