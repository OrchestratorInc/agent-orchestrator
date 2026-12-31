//go:build windows

package hookutil

import (
	"os"
	"time"

	"golang.org/x/sys/windows"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Windows refuses to rename a file another process is briefly reading.
func renameHeldFile(from, to string) (bool, error) {
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := os.Rename(from, to)
		if err == nil || !heldOpen(err) || time.Now().After(deadline) {
			return true, err
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func heldOpen(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
