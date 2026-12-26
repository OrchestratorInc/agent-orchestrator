//go:build windows

package persistenthost

import (
	"errors"
	"time"

	"golang.org/x/sys/windows"
)

// terminateHostProcess ends the host process. The provider tree is in a
// kill-on-close job that the host owns, so it ends with the host.
func terminateHostProcess(pid int, _ time.Duration) error {
	handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid))
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	return windows.TerminateProcess(handle, 1)
}
