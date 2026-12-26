//go:build !windows

package httpd

import (
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// EACCES (a privileged port) is a configuration error, not a reason to move ports.
func canRetryOnEphemeralPort(err error) bool {
	return errors.Is(err, syscall.EADDRINUSE)
}
