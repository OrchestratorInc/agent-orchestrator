//go:build windows

package httpd

import (
	"golang.org/x/sys/windows"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Windows reports a port in a reserved range (Hyper-V, WinNAT) as WSAEACCES.
func canRetryOnEphemeralPort(err error) bool {
	return errors.Is(err, windows.WSAEADDRINUSE) || errors.Is(err, windows.WSAEACCES)
}
