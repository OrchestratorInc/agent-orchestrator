//go:build !windows

package httpd

import (
	"syscall"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func isAddrInUse(err error) bool {
	return errors.Is(err, syscall.EADDRINUSE)
}
