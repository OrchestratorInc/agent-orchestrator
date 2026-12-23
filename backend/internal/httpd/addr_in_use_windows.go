//go:build windows

package httpd

import (
	"golang.org/x/sys/windows"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func isAddrInUse(err error) bool {
	return errors.Is(err, windows.WSAEADDRINUSE)
}
